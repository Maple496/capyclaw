/**
 * peek（焦点/光标追踪展收）整体退役回归。
 *
 * PERMANENT 固定存在下 peek 是死逻辑（收起条件带 && !PERMANENT 永不置 off），却挂 5 个
 * document 监听、每次鼠标移动跑 elementFromPoint + getBoundingClientRect。生产已整体删除：
 * 面板常显 = 直接复用 dsh 原生「会话面板一直在那儿」的行为。本套盯死退役终态：
 *  1. boot/swap 不装任何新 document 监听（五监听全删）；
 *  2. PEEK_ATTR 永不置 off、面板常显；焦点/光标事件不再改变任何状态（awake 等字段已删）；
 *  3. removeLegacyPeekListeners 摘掉预置的 __CAPYCLAW_PEEK_LISTENERS__ 旧监听并清 window 记账（热更兼容）；
 *  4. __internals 不再导出旧 peek 函数/常量；CSS 十四条、无 peek 三规则。
 * PEEK_ATTR 常量保留仅用于 healStalePin/releasePin 清旧 DOM 残留（见 sidebar-repin）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootStress, invariants, PEEK_ATTR, STYLE_ID } from './_host.mjs'

const OUTSIDE = { parentElement: null }
const RETIRED_INTERNALS = [
  'peekInside', 'clearPeekTimer', 'applyPeekAttr', 'refreshPeek', 'peekEvaluate',
  'peekPointInWindow', 'schedulePeekEval', 'resetPeek', 'installPeekListeners', 'PEEK_COLLAPSE_MS',
]
const RETIRED_FIELDS = ['awake', 'peekFocus', 'peekHover', 'peekX', 'peekY', 'peekTimer', 'peekEvalTimer']

test('peek 退役：boot/swap 不装任何新 document 监听（焦点/光标追踪整体删除）', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap()
  b.clock.frames(6)
  const live = Object.keys(b.host.docListeners).filter((t) => (b.host.docListeners[t] || []).length > 0)
  assert.deepEqual(live, [], 'document 上没有任何监听：focusin/focusout/mousemove/mouseover/mouseout 全退役')
  /* 灌事件也应是空操作：没有监听接它们，不再跑命中测试/布局读取。 */
  b.host.setFocus(b.host.conv.card)
  b.host.point(b.host.conv.seat)
  b.host.fireDoc('focusin', { target: b.host.conv.card })
  b.host.fireDoc('mousemove', { clientX: 400, clientY: 800 })
  b.host.fireDoc('mouseover', { target: b.host.conv.card })
  b.clock.advance(400)
  assert.deepEqual(b.host.errors, [])
  invariants(b, 'peek-retired-listeners', defects)
  assert.deepEqual(defects, [])
})

test('peek 退役：PEEK_ATTR 永不置 off、面板常显；焦点/光标事件不改变任何状态', () => {
  const b = bootStress()
  const defects = []
  b.ui.swap()
  b.clock.frames(6)
  const N = b.internals.NATIVE
  const panel = b.host.conv.panel
  assert.equal(N.open, true)
  assert.equal(panel.attrs[PEEK_ATTR], undefined, 'boot 即无 peek 属性')
  assert.notEqual(panel.written.visibility, 'hidden', '面板常显')
  /* 焦点进/出、光标进/出、掠过面板：全都不该再翻转任何 peek 状态。 */
  b.host.setFocus(b.host.conv.card)
  b.host.fireDoc('focusin', { target: b.host.conv.card })
  b.host.point(b.host.conv.seat)
  b.host.fireDoc('mousemove', { clientX: 400, clientY: 800 })
  b.clock.advance(1)
  b.host.setFocus(null)
  b.host.point(OUTSIDE)
  b.host.fireDoc('focusout', { target: b.host.conv.card, relatedTarget: null })
  b.host.fireDoc('mouseout', { target: b.host.conv.seat, relatedTarget: null })
  b.host.fireDoc('mousemove', { clientX: 1200, clientY: 800 })
  b.clock.advance(400)
  assert.equal(panel.attrs[PEEK_ATTR], undefined, '永不 off')
  assert.notEqual(panel.written.visibility, 'hidden', '事件过后仍常显')
  for (const f of RETIRED_FIELDS) assert.equal(N[f], undefined, `退役字段 ${f} 不该复活`)
  assert.equal(b.clock.timers.size, 0, '没有 peek 防抖/评估定时器残留')
  invariants(b, 'peek-retired-visible', defects)
  assert.deepEqual(defects, [])
})

test('peek 退役：removeLegacyPeekListeners 摘掉预置旧监听并清 window 记账（热更兼容）', () => {
  const b = bootStress()
  /* 模拟从 peek 时代热更过来：旧闭包的 document 监听还挂着 + window 记账在。 */
  const hMove = () => {}
  const hFocus = () => {}
  globalThis.document.addEventListener('mousemove', hMove)
  globalThis.document.addEventListener('focusin', hFocus)
  b.window.__CAPYCLAW_PEEK_LISTENERS__ = [['mousemove', hMove], ['focusin', hFocus]]
  assert.equal(b.host.docListeners.mousemove.length, 1)
  assert.equal(b.host.docListeners.focusin.length, 1)

  b.internals.removeLegacyPeekListeners()
  assert.deepEqual(b.host.docListeners.mousemove || [], [], '旧 mousemove 监听摘掉')
  assert.deepEqual(b.host.docListeners.focusin || [], [], '旧 focusin 监听摘掉')
  assert.equal(b.window.__CAPYCLAW_PEEK_LISTENERS__, undefined, 'window 记账清掉')
  /* 幂等：再叫一次不抛错、不误摘别人。 */
  const hOther = () => {}
  globalThis.document.addEventListener('mousemove', hOther)
  b.internals.removeLegacyPeekListeners()
  assert.equal(b.host.docListeners.mousemove.length, 1, '只摘记账里的，不动新监听')
  assert.deepEqual(b.host.errors, [])
})

test('peek 退役：__internals 不再导出旧 peek 函数；CSS 十四条、无 peek 三规则', () => {
  const b = bootStress()
  const defects = []
  for (const name of RETIRED_INTERNALS) {
    assert.equal(b.internals[name], undefined, `旧导出 ${name} 已删`)
  }
  assert.equal(typeof b.internals.removeLegacyPeekListeners, 'function', '热更兼容入口保留')
  assert.equal(b.internals.PEEK_ATTR, PEEK_ATTR, 'PEEK_ATTR 常量保留（旧 DOM 清理用）')
  const css = b.headNodes.find((n) => n.id === STYLE_ID).textContent
  assert.equal(css.match(/\{/g).length, 14, '十四条规则：原十一条 + 侧栏折叠三条（peek 三条已退役）')
  assert.doesNotMatch(css, /data-capyclaw-peek/, 'peek 三规则（面板藏/座位显/壳藏）已删')
  invariants(b, 'peek-retired-exports', defects)
  assert.deepEqual(defects, [])
})
