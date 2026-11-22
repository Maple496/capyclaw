/**
 * 回归：切会话卡死（真·同层搬移引入）。
 *
 * 根因：MO observe childList+subtree。切会话时 React 卸载旧节点，removeChild 被容错补丁吞掉
 * （旧节点留在槽里）；旧重钉逻辑把已卸载的旧节点搬回主区「复活」，它比槽里新节点大 →
 * largestVisible 下一拍选旧 → 再重钉搬回 → 新旧无限来回 = 主线程死循环。
 * 修复：__capyclawSwallowed 标记 + detachFromSidebar（只摘不复活）+ prevPinEl 断两拍来回。
 * 这里逐条断言修复性质，不依赖布局感知的假矩形。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { bootStress, CHAT_WINDOW_ATTR } from './_host.mjs'

const SLOT_SEL = '[data-capyclaw-dock-slot]'

test('freeze: boot 即内嵌，原父被打容错补丁', () => {
  const b = bootStress()
  const N = b.internals.NATIVE
  const panel = b.host.conv.panel
  assert.equal(N.open, true, '固定存在：boot 后应已开')
  assert.ok(panel.parentElement, 'panel 应有父')
  assert.notEqual(panel.parentElement.attrs['data-capyclaw-dock-slot'], undefined, 'panel 应被搬进侧栏槽')
  assert.equal(b.host.conv.homeParent.__capyclawPatched, true, '原父应被打容错补丁')
})

test('freeze: React 卸载被吞时打 __capyclawSwallowed，节点留在槽里', () => {
  const b = bootStress()
  const panel = b.host.conv.panel
  const home = b.host.conv.homeParent
  const slot = panel.parentElement
  const ret = home.removeChild(panel) // React 卸载：孩子已在槽里 → 吞掉
  assert.equal(ret, panel)
  assert.equal(panel.__capyclawSwallowed, true, '被吞的卸载应打僵尸标记')
  assert.equal(panel.parentElement, slot, '节点仍留在槽里（未被真正移除）')
  assert.equal(home.contains(panel), false)
})

test('freeze: detachFromSidebar 只摘不复活 + 拆空槽 + 原父补丁保留', () => {
  const b = bootStress()
  const panel = b.host.conv.panel
  const home = b.host.conv.homeParent
  const col = b.host.sidebar.col
  home.removeChild(panel) // 打标记
  b.internals.detachFromSidebar(panel)
  assert.equal(panel.parentNode, null, '僵尸应被摘离槽')
  assert.equal(globalThis.document.contains(panel), false, '僵尸不得复活回文档')
  assert.equal(globalThis.document.body.querySelector(SLOT_SEL), null, '空槽应拆掉')
  assert.equal(home.__capyclawPatched, true, '原父容错补丁保留（React 后续清理不抛）')
  assert.doesNotThrow(() => home.removeChild(panel), '补丁保留 ⇒ 再次卸载不抛 NotFoundError')
  assert.equal(panel.__capyclawDockHome, null)
  void col
})

test('freeze: 切会话重钉不复活僵尸，且多拍不来回', () => {
  const b = bootStress()
  const old = b.host.conv.panel
  const oldHome = b.host.conv.homeParent
  oldHome.removeChild(old) // React 卸载旧会话（吞掉 + 打标记），旧节点留在槽里
  const neu = b.host.switchSession() // 挂载新会话 + 敲 MO
  const N = b.internals.NATIVE
  assert.equal(N.el, neu.panel, '应重钉到新会话节点')
  assert.notEqual(neu.panel.parentElement.attrs['data-capyclaw-dock-slot'], undefined, '新节点应进槽')
  assert.equal(old.parentNode, null, '旧僵尸只摘不复活')
  assert.equal(globalThis.document.contains(old), false, '旧僵尸不得回到主区')
  for (let i = 0; i < 6; i += 1) b.host.mutate() // 搬移引发的 childList 再敲 MO 多拍
  assert.equal(N.el, neu.panel, '多拍后仍钉新节点（不来回重钉）')
  assert.equal(globalThis.document.contains(old), false, '多拍后僵尸仍未复活')
  assert.equal(b.host.errors.length, 0, '不应有 observer 抛错: ' + b.host.errors.join(';'))
})

test('freeze: prevPinEl 断两拍来回，同节点一拍后清记忆', () => {
  const b = bootStress()
  const N = b.internals.NATIVE
  const rootNow = b.host.conv.panel // 当前 largestVisible 会选中的节点
  const fake = { getAttribute: () => null, setAttribute: () => {}, removeAttribute: () => {}, style: {} }
  N.el = fake // 假装当前钉的是别的节点
  N.prevPinEl = rootNow // 上一拍刚换下的就是现在可见的这个 → 应断环不换回
  b.host.mutate()
  assert.equal(N.el, fake, 'root===prevPinEl 时不得重钉（断两拍来回）')
  N.prevPinEl = null // 模拟停留当前节点一整拍后清记忆
  b.host.mutate()
  assert.equal(N.el, rootNow, '清记忆后合法重钉回可见节点')
  assert.notEqual(rootNow.attrs[CHAT_WINDOW_ATTR], undefined, '重钉应打标记')
})
