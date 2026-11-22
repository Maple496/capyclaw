// 回归测试：gallery/app.js 的 IntersectionObserver 泄漏
// 修复前：render() 每次（搜索每个键击）都 new IntersectionObserver，从不 disconnect 旧的，
//         旧 observer 持有已 detach 的节点，随渲染次数累积。
// 修复后：mountPreviews 先 disconnect 上一个 observer，任意时刻只有最新一个存活。
//
// 单独跑：node --test test/gallery.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { test } from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'gallery', 'app.js'), 'utf8')

const instances = []
class FakeIntersectionObserver {
  constructor(cb, opts) { this.cb = cb; this.opts = opts; this.disconnected = false; this.observed = []; instances.push(this) }
  observe(el) { this.observed.push(el) }
  unobserve(el) { this.observed = this.observed.filter((x) => x !== el) }
  disconnect() { this.disconnected = true; this.observed = [] }
}

function makeEl(sel) {
  return {
    sel, textContent: '', placeholder: '', innerHTML: '', hidden: false, className: '',
    style: {}, dataset: {}, _h: {},
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { (this._h[type] ||= []).push(fn) },
    setAttribute() {}, appendChild() {}, closest() { return null },
    querySelector() { return null },
    querySelectorAll(s) { return s === '[data-live]' ? this._liveNodes || [] : [] },
  }
}

function buildSandbox() {
  const els = new Map()
  const content = makeEl('#content')
  // 两张 html 卡片 → 两个 [data-live] 预览节点
  content._liveNodes = [makeEl('live1'), makeEl('live2')]
  content._liveNodes.forEach((n, i) => { n.dataset.live = `/u${i}` })
  els.set('#content', content)
  const document = {
    documentElement: { dataset: {}, lang: '' },
    body: { style: {} },
    fullscreenElement: null,
    querySelector(sel) { if (!els.has(sel)) els.set(sel, makeEl(sel)); return els.get(sel) },
    addEventListener() {}, createElement() { return makeEl('created') },
  }
  const sandbox = {
    navigator: { language: 'zh-CN' },
    matchMedia: () => ({ matches: false }),
    document,
    IntersectionObserver: FakeIntersectionObserver,
    location: { origin: 'http://x', search: '' },
    parent: { postMessage() {} },
    confirm: () => true,
    console: { error() {}, warn() {}, log() {} },
    URLSearchParams,
    fetch: async () => ({
      ok: true,
      json: async () => ({ works: [
        { id: 'w1', title: 'Alpha', kind: 'html', category: 'page', url: '/u0', entry: 'index.html', updatedAt: '2026-01-01', files: [] },
        { id: 'w2', title: 'Beta', kind: 'html', category: 'page', url: '/u1', entry: 'index.html', updatedAt: '2026-01-02', files: [] },
      ] }),
    }),
    addEventListener() {},
    setTimeout: () => 0, clearTimeout() {},
  }
  sandbox.window = sandbox
  return { sandbox, els }
}

const flush = () => new Promise((r) => setImmediate(r))

test('多次 render 后旧 IntersectionObserver 全部 disconnect，只有最新一个存活', async () => {
  instances.length = 0
  const { sandbox, els } = buildSandbox()
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox, { filename: 'gallery/app.js' })
  await flush(); await flush() // 等 load() → 首次 render

  assert.equal(instances.length, 1, '首帧应建一个 observer')
  assert.equal(instances[0].observed.length, 2, '两个预览节点都被 observe')
  assert.equal(instances[0].disconnected, false)

  // 模拟搜索键击：每次 input 都触发 render → mountPreviews
  const q = els.get('#q')
  for (const value of ['A', 'Al', 'Alp']) {
    q._h.input[0]({ target: { value } })
  }
  assert.equal(instances.length, 4, '首帧 + 3 次键击 = 4 个 observer 被创建')
  // 修复前：前 3 个都不会 disconnect（泄漏）。修复后：除最新外全部 disconnect。
  for (let i = 0; i < instances.length - 1; i++) {
    assert.equal(instances[i].disconnected, true, `第 ${i} 个旧 observer 应已 disconnect`)
  }
  assert.equal(instances[instances.length - 1].disconnected, false, '最新 observer 仍在工作')
})