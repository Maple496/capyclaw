/**
 * 工作台 UI hint 定时器回归（browser app.js 审计修复：hideFrame 必须取消 showFrame 的 5s 定时器）。
 *
 * app.js 是无 export 的 IIFE，整页加载需要完整 DOM/SSE。这里从源码精确提取
 * showFrame/hideFrame 两个函数体，注入受控的 state/els/假定时器，功能验证真实逻辑：
 *   - showFrame 挂起 5s hint 定时器并存句柄；
 *   - hideFrame 取消该定时器（修复前不取消，画面隐藏后旧定时器仍会改 hint 状态）；
 *   - showFrame 重入先清旧句柄再挂新（不累积）。
 * 提取失败会响亮报错（assert.ok(match)），不会静默通过。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_SRC = fs.readFileSync(path.join(HERE, '..', 'src', 'ui', 'app.js'), 'utf8')

function extract(name) {
  const m = APP_SRC.match(new RegExp(`function ${name}\\(\\) \\{[\\s\\S]*?\\n  \\}`))
  assert.ok(m, `应能从 app.js 提取 ${name} 函数体`)
  return m[0]
}

function harness() {
  let nextId = 1
  const pending = new Map()
  const cleared = []
  const state = { hasFrame: false, hintTimer: null }
  const els = {
    placeholder: { hidden: false },
    frame: { classList: { add() {}, remove() {} }, removeAttribute() {} },
    hint: { hidden: false },
  }
  const setTimeoutFake = (fn, ms) => { const id = nextId++; pending.set(id, { fn, ms }); return id }
  const clearTimeoutFake = (id) => { cleared.push(id); pending.delete(id) }
  const factory = new Function('state', 'els', 'setTimeout', 'clearTimeout',
    `${extract('showFrame')}\n${extract('hideFrame')}\nreturn { showFrame, hideFrame }`)
  const fns = factory(state, els, setTimeoutFake, clearTimeoutFake)
  return { ...fns, state, els, pending, cleared }
}

test('showFrame 挂起 5s hint 定时器并存句柄', () => {
  const h = harness()
  h.showFrame()
  assert.equal(h.state.hasFrame, true)
  assert.equal(h.els.hint.hidden, false)
  assert.ok(h.state.hintTimer != null, '应存下定时器句柄')
  assert.ok(h.pending.has(h.state.hintTimer))
  assert.equal(h.pending.get(h.state.hintTimer).ms, 5000)
})

test('hideFrame 取消 pending hint 定时器（核心修复）', () => {
  const h = harness()
  h.showFrame()
  const id = h.state.hintTimer
  assert.ok(h.pending.has(id))
  h.hideFrame()
  assert.ok(h.cleared.includes(id), 'hideFrame 必须 clearTimeout 该句柄')
  assert.ok(!h.pending.has(id), '定时器应被移除，不会再触发')
  assert.equal(h.state.hintTimer, null, '句柄置空')
  assert.equal(h.state.hasFrame, false)
  /* 画面已隐藏后，即便「时间流逝」也没有残留定时器去改 hint 状态。 */
  assert.equal(h.pending.size, 0)
})

test('showFrame 重入先清旧句柄再挂新（不累积定时器）', () => {
  const h = harness()
  h.showFrame()
  const id1 = h.state.hintTimer
  /* 模拟外部把 hasFrame 复位但句柄仍在：showFrame 自身应先清旧。 */
  h.state.hasFrame = false
  h.showFrame()
  assert.ok(h.cleared.includes(id1), '重入应清掉旧句柄')
  assert.notEqual(h.state.hintTimer, id1)
  assert.equal(h.pending.size, 1, '只留最新一个定时器')
})

test('静态守护：state 声明 hintTimer 且 hideFrame 含 clearTimeout(state.hintTimer)', () => {
  assert.match(APP_SRC, /hintTimer:\s*null/, 'state 应声明 hintTimer')
  const hide = extract('hideFrame')
  assert.match(hide, /clearTimeout\(state\.hintTimer\)/, 'hideFrame 必须取消 hintTimer')
})