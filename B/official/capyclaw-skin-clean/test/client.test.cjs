/*
 * @capyclaw/skin-clean 浏览器半最小回归（node --test，无需浏览器/认证）。
 * 用法：node --test test/client.test.cjs
 * vm 沙箱加载 client/client.js；mock document/MutationObserver/localStorage 无关。
 * 覆盖：apply 钉标题+样式表、外部改标题被钉回、dispose 还原原标题并断 observer、
 *       重复挂载共享 observer 且任意卸载顺序最后一份才还原、启用前已是品牌名不误还原、
 *       BOOT 注入品牌/标题、卸载后再 apply 可用、同一份 cleanup 幂等。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const LOCAL = path.join(__dirname, '..', 'client', 'client.js')
const SRC = fs.existsSync(LOCAL) ? LOCAL : path.join(__dirname, '..', '..', '..', 'official', 'capyclaw-skin-clean', 'client', 'client.js')
const CODE = fs.readFileSync(SRC, 'utf8')

function makeEnv(opts) {
  opts = opts || {}
  const tags = []
  const observers = []
  const document = {
    title: opts.title === undefined ? 'DSH' : opts.title,
    createElement: () => ({
      dataset: {}, textContent: '', removed: false,
      remove() { this.removed = true; const i = tags.indexOf(this); if (i >= 0) tags.splice(i, 1) },
    }),
    head: { appendChild: t => { tags.push(t); return t } },
  }
  class MutationObserverStub {
    constructor(cb) { this.cb = cb; this.target = null; this.disconnected = false; observers.push(this) }
    observe(target, options) { this.target = target; this.options = options }
    disconnect() { this.disconnected = true; this.target = null }
  }
  const sandbox = {
    window: { __ModuleLoader__: { load: d => { sandbox.__loaded = d } } },
    document,
    MutationObserver: MutationObserverStub,
    console: { error: () => {}, warn: () => {}, log: () => {} },
  }
  if (opts.boot) sandbox.__DSH_SKIN_CLEAN__ = opts.boot
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox, { filename: SRC })
  const api = sandbox.__loaded.factory()
  function newCtx() {
    const effects = []
    const ctx = { effect: (fn, label) => { effects.push({ label, cleanup: fn() }) } }
    return {
      ctx, effects,
      dispose: () => { for (let i = effects.length - 1; i >= 0; i -= 1) effects[i].cleanup() },
      cleanupOf: label => effects.find(e => e.label === label).cleanup,
    }
  }
  return { api, newCtx, document, tags, observers }
}
const liveObservers = env => env.observers.filter(o => !o.disconnected)

test('apply 钉住窗口标题并插入样式表', () => {
  const env = makeEnv()
  const m = env.newCtx()
  env.api.apply(m.ctx)
  assert.strictEqual(env.document.title, 'CapyClaw')
  assert.strictEqual(env.tags.length, 1)
  assert.strictEqual(env.tags[0].dataset.plugin, '@capyclaw/skin-clean')
  assert.strictEqual(liveObservers(env).length, 1)
  assert.strictEqual(liveObservers(env)[0].target, env.document.head)
  m.dispose()
})

test('外部改标题 ⇒ observer 回调钉回', () => {
  const env = makeEnv()
  const m = env.newCtx()
  env.api.apply(m.ctx)
  env.document.title = '别的东西'
  liveObservers(env)[0].cb()
  assert.strictEqual(env.document.title, 'CapyClaw')
  m.dispose()
})

test('dispose 还原启用前标题、断 observer、移除样式表', () => {
  const env = makeEnv({ title: 'DeepSeek Harness' })
  const m = env.newCtx()
  env.api.apply(m.ctx)
  m.dispose()
  assert.strictEqual(env.document.title, 'DeepSeek Harness')
  assert.strictEqual(liveObservers(env).length, 0)
  assert.strictEqual(env.tags.length, 0)
})

test('重复挂载：共享一个 observer，先卸载第一份仍钉住，最后一份才还原', () => {
  const env = makeEnv({ title: 'DSH' })
  const a = env.newCtx()
  env.api.apply(a.ctx)
  const b = env.newCtx()
  env.api.apply(b.ctx)
  assert.strictEqual(env.observers.length, 1, '共享 observer，不重复装')
  a.dispose()
  assert.strictEqual(env.document.title, 'CapyClaw', '第一份卸载不得还原')
  assert.strictEqual(liveObservers(env).length, 1)
  env.document.title = '路由改的'
  liveObservers(env)[0].cb()
  assert.strictEqual(env.document.title, 'CapyClaw', '幸存 observer 仍钉住')
  b.dispose()
  assert.strictEqual(env.document.title, 'DSH', '最后一份卸载还原原标题')
  assert.strictEqual(liveObservers(env).length, 0)
  assert.strictEqual(env.tags.length, 0)
})

test('重复挂载：先卸载最后安装的一份，同样最后一份才还原', () => {
  const env = makeEnv({ title: 'DSH' })
  const a = env.newCtx()
  env.api.apply(a.ctx)
  const b = env.newCtx()
  env.api.apply(b.ctx)
  b.dispose()
  assert.strictEqual(env.document.title, 'CapyClaw')
  assert.strictEqual(liveObservers(env).length, 1)
  a.dispose()
  assert.strictEqual(env.document.title, 'DSH')
  assert.strictEqual(liveObservers(env).length, 0)
})

test('启用前标题已是品牌名 ⇒ 卸载不误还原', () => {
  const env = makeEnv({ title: 'CapyClaw' })
  const m = env.newCtx()
  env.api.apply(m.ctx)
  m.dispose()
  assert.strictEqual(env.document.title, 'CapyClaw')
})

test('BOOT 注入品牌与标题生效', () => {
  const env = makeEnv({ boot: { brand: 'X.com', headline: 'MyApp' } })
  const m = env.newCtx()
  env.api.apply(m.ctx)
  assert.strictEqual(env.document.title, 'MyApp')
  assert.ok(env.tags[0].textContent.includes('X.com'))
  assert.ok(env.tags[0].textContent.includes('MyApp'))
  m.dispose()
  assert.strictEqual(env.document.title, 'DSH')
})

test('卸载后再 apply 可用（共享态已重置）', () => {
  const env = makeEnv({ title: 'DSH' })
  const m1 = env.newCtx()
  env.api.apply(m1.ctx)
  m1.dispose()
  const m2 = env.newCtx()
  env.api.apply(m2.ctx)
  assert.strictEqual(env.document.title, 'CapyClaw')
  assert.strictEqual(liveObservers(env).length, 1)
  m2.dispose()
  assert.strictEqual(env.document.title, 'DSH')
})

test('同一份 cleanup 重复调用幂等，不破坏后续挂载', () => {
  const env = makeEnv({ title: 'DSH' })
  const a = env.newCtx()
  env.api.apply(a.ctx)
  const b = env.newCtx()
  env.api.apply(b.ctx)
  const cleanA = a.cleanupOf('skin-clean: window title')
  cleanA()
  cleanA()
  assert.strictEqual(env.document.title, 'CapyClaw', '重复 cleanup 不得提前还原')
  assert.strictEqual(liveObservers(env).length, 1)
  b.dispose()
  assert.strictEqual(env.document.title, 'DSH')
  assert.strictEqual(liveObservers(env).length, 0)
})
